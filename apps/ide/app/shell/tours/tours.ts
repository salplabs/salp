import { createEffect, createMemo, type Accessor } from '@solidjs/signals'
import { untrack } from 'solid-js'
import type { GuidedTourId } from './guidedTours'
import {
  guidedTourSteps,
  type TourCommand,
  type TourEnvironment,
  type TourOs
} from './guidedTourSteps'
import { readStored, writeStored, type PersistentStorage } from '~/shared/persistentStorage'

export const GUIDED_TOURS_OFFERED_KEY = 'salp-ide-guided-tours-offered'

/** `stepId` keeps the place when steps come or go, such as the server step once its status loads. */
export type ActiveGuidedTour = { id: GuidedTourId; step: number; stepId?: string }

export type GuidedTourOfferInput = {
  offered: ReadonlySet<string>
  active: boolean
  restoring: boolean
  mobile: boolean
  hasProject: boolean
  catalogLoading: boolean
  projectCount: number
}

/**
 * Your First Mob offers itself once, when the first project opens. The welcome screen of the Library
 * already lists what Get Started explains, so that tour only starts from Help.
 */
export function guidedTourOffer(input: GuidedTourOfferInput): GuidedTourId | null {
  // Until the saved projects load, a returning user looks like a first-time one.
  if (input.active || input.restoring || input.mobile || input.catalogLoading) return null
  // Someone with several projects already knows their way around; Help still lists the tour.
  return input.hasProject && input.projectCount <= 1 && !input.offered.has('first-mob')
    ? 'first-mob'
    : null
}

export function readOfferedTours(storage: PersistentStorage | null): Set<string> {
  try {
    const value = JSON.parse(readStored(storage, GUIDED_TOURS_OFFERED_KEY) ?? '[]')
    return new Set(Array.isArray(value) ? value.filter(id => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

export function tourOs(
  platform = typeof navigator === 'undefined' ? '' : navigator.userAgent
): TourOs {
  if (/Mac|iPhone|iPad/i.test(platform)) return 'mac'
  if (/Win/i.test(platform)) return 'windows'
  if (/Linux|X11|CrOS/i.test(platform)) return 'linux'
  return 'other'
}

type GuidedToursOptions = {
  active: Accessor<ActiveGuidedTour | null>
  setActive(value: ActiveGuidedTour | null): void
  environment: Accessor<TourEnvironment>
  offer: Accessor<Omit<GuidedTourOfferInput, 'offered' | 'active'>>
  storage: PersistentStorage | null
  run(command: TourCommand): void
}

export type GuidedTours = ReturnType<typeof createGuidedTours>

export function createGuidedTours(options: GuidedToursOptions) {
  let offered = readOfferedTours(options.storage)
  const markOffered = (id: GuidedTourId) => {
    offered = new Set([...offered, id])
    writeStored(options.storage, GUIDED_TOURS_OFFERED_KEY, JSON.stringify([...offered]))
  }
  createEffect(
    () => guidedTourOffer({ ...options.offer(), offered, active: !!options.active() }),
    id => {
      if (!id) return
      markOffered(id)
      options.setActive({ id, step: 0 })
    }
  )
  const stepIds = (id: GuidedTourId, environment: TourEnvironment) =>
    guidedTourSteps(id, environment).map(step => step.id)
  const tour = createMemo(
    () => {
      const active = options.active()
      if (!active) return null
      const ids = stepIds(active.id, options.environment())
      const kept = active.stepId ? ids.indexOf(active.stepId) : -1
      return {
        id: active.id,
        step: kept >= 0 ? kept : Math.min(active.step, Math.max(0, ids.length - 1))
      }
    },
    { equals: (before, next) => before?.id === next?.id && before?.step === next?.step }
  )
  return {
    tour,
    environment: options.environment,
    setStep(step: number) {
      const active = untrack(options.active)
      if (!active) return
      const ids = stepIds(active.id, untrack(options.environment))
      const index = Math.min(Math.max(0, step), Math.max(0, ids.length - 1))
      options.setActive({ id: active.id, step: index, stepId: ids[index] })
    },
    close() {
      const active = untrack(options.active)
      if (active) markOffered(active.id)
      options.setActive(null)
    },
    run: options.run
  }
}
