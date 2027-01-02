// @vitest-environment jsdom
import { memoryStorage } from '../../../test/memoryStorage'
import { createRoot, createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import type { TourEnvironment } from './guidedTourSteps'
import {
  GUIDED_TOURS_OFFERED_KEY,
  guidedTourOffer,
  readOfferedTours,
  tourOs,
  createGuidedTours,
  type ActiveGuidedTour,
  type GuidedTourOfferInput
} from './tours'

const base: GuidedTourOfferInput = {
  offered: new Set(),
  active: false,
  restoring: false,
  mobile: false,
  hasProject: false,
  catalogLoading: false,
  projectCount: 0
}

const environment: TourEnvironment = {
  desktop: true,
  os: 'linux',
  hasProject: false,
  minecraft: { edition: 'stable', state: 'missing', comMojang: null },
  server: 'native',
  serverNote: null,
  buildShortcut: null
}

describe('guidedTourOffer', () => {
  it('offers Your First Mob once a project opens, and nothing on the welcome screen', () => {
    expect(guidedTourOffer(base)).toBeNull()
    expect(guidedTourOffer({ ...base, hasProject: true })).toBe('first-mob')
    expect(
      guidedTourOffer({ ...base, offered: new Set(['first-mob']), hasProject: true })
    ).toBeNull()
  })

  it('waits for saved projects to load before offering the mob tour', () => {
    expect(
      guidedTourOffer({ ...base, hasProject: true, projectCount: 0, catalogLoading: true })
    ).toBeNull()
  })

  it('leaves people who already have several projects alone', () => {
    expect(guidedTourOffer({ ...base, hasProject: true, projectCount: 1 })).toBe('first-mob')
    expect(guidedTourOffer({ ...base, hasProject: true, projectCount: 4 })).toBeNull()
  })

  it('waits for restores and wide windows', () => {
    const open = { ...base, hasProject: true }
    expect(guidedTourOffer({ ...open, restoring: true })).toBeNull()
    expect(guidedTourOffer({ ...open, mobile: true })).toBeNull()
    expect(guidedTourOffer({ ...open, active: true })).toBeNull()
  })
})

describe('createGuidedTours', () => {
  function mount(storage = memoryStorage()) {
    const run = vi.fn()
    let setOffer!: (value: Partial<GuidedTourOfferInput>) => void
    let active!: () => ActiveGuidedTour | null
    let model!: ReturnType<typeof createGuidedTours>
    let setEnvironment!: (value: Partial<TourEnvironment>) => void
    const dispose = createRoot(dispose => {
      const [env, setEnv] = createSignal(environment, { ownedWrite: true })
      setEnvironment = value => setEnv(previous => ({ ...previous, ...value }))
      const [tour, setTour] = createSignal<ActiveGuidedTour | null>(null, { ownedWrite: true })
      const [offer, setOfferState] = createSignal<Omit<GuidedTourOfferInput, 'offered' | 'active'>>(
        { ...base },
        { ownedWrite: true }
      )
      setOffer = value => setOfferState(previous => ({ ...previous, ...value }))
      active = tour
      model = createGuidedTours({
        active: tour,
        setActive: value => setTour(() => value),
        environment: env,
        offer,
        storage,
        run
      })
      return dispose
    })
    flush()
    return { model, run, setOffer, setEnvironment, active, dispose, storage }
  }

  it('starts Your First Mob when the first project opens, once, and remembers it', () => {
    const view = mount()
    expect(view.active()).toBeNull()
    view.setOffer({ hasProject: true })
    flush()
    expect(view.active()).toEqual({ id: 'first-mob', step: 0 })
    expect(readOfferedTours(view.storage)).toEqual(new Set(['first-mob']))
    view.model.close()
    flush()
    view.setOffer({ hasProject: false })
    flush()
    view.setOffer({ hasProject: true })
    flush()
    expect(view.active()).toBeNull()
    view.dispose()
  })

  it('keeps steps within the tour and routes commands', () => {
    const view = mount(memoryStorage({ [GUIDED_TOURS_OFFERED_KEY]: '["get-started"]' }))
    view.setOffer({ hasProject: true })
    flush()
    view.model.setStep(99)
    flush()
    expect(view.active()?.step).toBe(7)
    view.model.setStep(-3)
    flush()
    expect(view.active()?.step).toBe(0)
    view.model.run({ kind: 'action', id: 'work.build' })
    expect(view.run).toHaveBeenCalledExactlyOnceWith({ kind: 'action', id: 'work.build' })
    view.dispose()
  })

  it('stays on the same step when another step comes or goes', () => {
    const view = mount(memoryStorage({ [GUIDED_TOURS_OFFERED_KEY]: '["get-started"]' }))
    view.setOffer({ hasProject: true })
    flush()
    view.model.setStep(7)
    flush()
    expect(view.active()?.stepId).toBe('world-sync')
    view.setEnvironment({ server: 'unsupported' })
    flush()
    expect(view.model.tour()).toEqual({ id: 'first-mob', step: 6 })
    view.dispose()
  })

  it('ignores unreadable progress', () => {
    expect(readOfferedTours(memoryStorage({ [GUIDED_TOURS_OFFERED_KEY]: '{oops' }))).toEqual(
      new Set()
    )
    expect(readOfferedTours(null)).toEqual(new Set())
  })
})

it('reads the operating system from the user agent', () => {
  expect(tourOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')).toBe('mac')
  expect(tourOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows')
  expect(tourOs('Mozilla/5.0 (X11; Linux x86_64)')).toBe('linux')
  expect(tourOs('')).toBe('other')
})
