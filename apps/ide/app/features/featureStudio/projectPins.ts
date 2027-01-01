import { createEffect, createSignal, onSettled, untrack } from 'solid-js'
import type { FeatureBase, FeatureBaseRef, FeatureBrowseSource } from '~/project/featurePlanning'
import { prunePins, refersTo, togglePin, type BaseListKeys } from './featureCatalog'
import { PIN_LIMIT } from './featurePins'
import type { FeatureStudioModel } from './featureStudio'

type PinState = { owner: string; pins: FeatureBaseRef[] }

export function createProjectPins(
  model: Pick<
    FeatureStudioModel,
    'ownerKey' | 'activation' | 'revision' | 'readPins' | 'updatePins'
  >,
  vanillaKey: () => string | null,
  listing: (base: FeatureBase) => {
    origin: BaseListKeys & { kind: string; source: FeatureBrowseSource }
    list: FeatureBase[] | undefined
  }
) {
  let disposed = false
  onSettled(() => () => {
    disposed = true
  })
  const [pinState, setPinState] = createSignal<PinState | null>(null)
  let revision = 0
  let pinRevision: string | number | null = null

  function accept(owner: string, work: Promise<FeatureBaseRef[]>, writing: boolean) {
    const request = ++revision
    const current = () => !disposed && request === revision && untrack(model.ownerKey) === owner
    work.then(
      pins => {
        if (current()) setPinState({ owner, pins })
      },
      cause => {
        if (writing) console.error('[salp] Could not save pinned features', cause)
        if (!current()) return
        // An earlier queued change may have succeeded. Leave unreadable files alone.
        if (writing) loadPins(owner, true)
        else setPinState(null)
      }
    )
  }

  function loadPins(owner: string | null, fresh: boolean) {
    if (!fresh) setPinState(null)
    if (owner && model.readPins) accept(owner, model.readPins(owner), false)
    else revision++
  }

  // Pins belong to the open project: read them when it changes, again on its
  // next activation when its storage could not be read yet, and again when
  // its files change, as a pull may have changed them.
  createEffect(
    () => `${model.ownerKey()}\0${model.activation() ?? ''}\0${model.revision()}`,
    () => {
      const owner = untrack(model.ownerKey)
      const revision = untrack(model.revision)
      const current = untrack(pinState)
      const fresh = current?.owner === owner
      if (fresh && pinRevision === revision) return
      pinRevision = revision
      loadPins(owner, fresh)
    }
  )
  const pins = () => {
    const current = pinState()
    return current?.owner === model.ownerKey() ? current.pins : null
  }
  /** Each click applies its requested state to the latest file, in click order. */
  function setPinned(base: FeatureBase, pinned: boolean) {
    const current = untrack(pinState)
    const owner = current?.owner
    const updatePins = model.updatePins
    if (!owner || owner !== untrack(model.ownerKey) || !updatePins) return
    const { origin, list } = untrack(() => listing(base))
    function change(pins: FeatureBaseRef[]) {
      if (pins.some(pin => refersTo(pin, base)) === pinned) return null
      // Leave hidden pins alone unless adding this one needs space.
      if (pinned && pins.length >= PIN_LIMIT && list && !disposed) {
        if (
          origin.owner === owner &&
          untrack(model.ownerKey) === owner &&
          untrack(model.revision) === origin.revision &&
          untrack(vanillaKey) === origin.vanilla
        ) {
          pins =
            prunePins(
              pins,
              origin.kind,
              origin.source === 'both' ? ['project', 'vanilla'] : [origin.source],
              list
            ) ?? pins
        }
      }
      return togglePin(pins, base)
    }
    accept(owner, updatePins(owner, change), true)
  }

  return { pins, setPinned }
}
