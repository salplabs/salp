import { createEffect, createMemo, type Accessor } from '@solidjs/signals'
import { untrack } from 'solid-js'
import {
  guidedTour,
  type GuidedTourId,
  type TourCommand,
  type TourEnvironment,
  type TourOs
} from '~/shared/guidedTours'
import { readStored, writeStored, type PersistentStorage } from '~/utils/persistentStorage'
import type { GuidedToursModel } from '../../windows/contracts'
import { windowModel } from './model'

export const GUIDED_TOURS_OFFERED_KEY = 'salp-ide-guided-tours-offered'

/** `stepId` keeps the place when steps come or go, such as the server step once its status loads. */
export type ActiveGuidedTour = { id: GuidedTourId; step: number; stepId?: string }

export type GuidedTourOfferInput = {
  offered: ReadonlySet<string>
  active: boolean
  /** The first-run workflow choice is made; tours never stack on that window. */
  onboarded: boolean
  restoring: boolean
  mobile: boolean
  hasProject: boolean
  libraryVisible: boolean
  catalogLoading: boolean
  projectCount: number
}

/**
 * Each tour offers itself once: Get Started on an empty Library, then Your First Mob
 * when the first project opens. Someone who opens a project first skips Get Started.
 */
export function guidedTourOffer(input: GuidedTourOfferInput): GuidedTourId | null {
  // Until the saved projects load, a returning user looks like a first-time one.
  if (input.active || !input.onboarded || input.restoring || input.mobile || input.catalogLoading)
    return null
  // Someone with several projects already knows their way around; Help still lists the tour.
  if (input.hasProject)
    return input.offered.has('first-mob') || input.projectCount > 1 ? null : 'first-mob'
  if (
    input.libraryVisible &&
    input.projectCount === 0 &&
    !input.offered.has('get-started') &&
    !input.offered.has('first-mob')
  )
    return 'get-started'
  return null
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

export function useGuidedTours(options: GuidedToursOptions): GuidedToursModel {
  let offered = readOfferedTours(options.storage)
  const markOffered = (...ids: GuidedTourId[]) => {
    offered = new Set([...offered, ...ids])
    writeStored(options.storage, GUIDED_TOURS_OFFERED_KEY, JSON.stringify([...offered]))
  }
  createEffect(
    () => guidedTourOffer({ ...options.offer(), offered, active: !!options.active() }),
    id => {
      if (!id) return
      // Opening a project retires the Library tour, so it never appears after the fact.
      markOffered(id, ...(id === 'first-mob' ? (['get-started'] as const) : []))
      options.setActive({ id, step: 0 })
    }
  )
  const stepIds = (id: GuidedTourId, environment: TourEnvironment) =>
    guidedTour(id)
      ?.steps(environment)
      .map(step => step.id) ?? []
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
  const state = {
    get tour() {
      return tour()
    },
    get environment() {
      return options.environment()
    }
  }
  return windowModel(state, {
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
    run: (command: TourCommand) => options.run(command)
  })
}
