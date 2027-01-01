import { getOwner, runWithOwner } from '@solidjs/signals'
import { entityEffectNames, type EntityState } from '@salplabs/model-viewer/core'
import { viewAssetListener } from '~/workbench/preview/assetListener'
import {
  createEntityEffectSet,
  NO_NAMES,
  type EffectLayerViewer,
  type EntityEffectSet
} from '../../entityEffectSet'
import type { PreviewLookups } from './lookups'
import type { PreviewOwner } from './owner'
import type { PreviewHost } from './types'

/** The particles and sounds of the open entity. */
export function createPreviewEffects(
  { props, viewerSession }: PreviewHost,
  {
    owner: { entityState, entityOwnerPath },
    lookups: { reportMissing }
  }: { owner: PreviewOwner; lookups: PreviewLookups }
) {
  const owner = getOwner()
  let isDisposed = false
  /** The open entity's effect set (`entityEffects`). */
  let effectSet: { context: object; set: EntityEffectSet } | null = null

  /**
   * The open entity's particles and sounds, which Play and the timeline both
   * read; recreated when the project context changes or retires.
   */
  function entityEffects(): EntityEffectSet | null {
    const context = props.context
    // The editor silences the timeline as it closes, when this panel may be gone already.
    if (!context || isDisposed) return null
    if (effectSet?.context !== context || !effectSet.set.isCurrent()) {
      effectSet?.set.dispose()
      const set = createEntityEffectSet(context, listener =>
        runWithOwner(owner, () => viewAssetListener(listener))
      )
      set.onResolved(() => reportMissing('effects', set.missing()))
      effectSet = { context, set }
    }
    const seed = entityOwnerPath()
    void effectSet.set.setOwners('entity', seed ? { paths: [seed], seed } : null)
    return effectSet.set
  }

  /** Play's layer of the effect set, attached to the viewer while Play runs. */
  let playEffects: {
    set: EntityEffectSet
    viewer: object
    state: EntityState
    loaded: Promise<void>
    detach(): void
  } | null = null
  /** Plays waiting for their effects to load (`preloadEntityEffects`). */
  let preloadingEffects = 0
  /** Detach Play's runtime and player; the loaded effects stay for the next Play. */
  function releaseEntityEffects() {
    const wired = playEffects
    playEffects = null
    wired?.detach()
  }

  function wireEntityEffects(viewer: EffectLayerViewer, state: EntityState) {
    const set = entityEffects()
    if (playEffects?.set === set && playEffects.viewer === viewer && playEffects.state === state)
      return
    if (playEffects && (playEffects.set !== set || playEffects.viewer !== viewer))
      releaseEntityEffects()
    if (!set) return
    const loaded = set.require('entity', state.definition ? entityEffectNames(state) : NO_NAMES)
    playEffects = {
      set,
      viewer,
      state,
      loaded,
      detach: playEffects?.detach ?? set.attach(viewer, 'entity')
    }
  }

  /**
   * Load the particles and sounds the entity fires before Play starts, so
   * the state it starts in fires them too. Resolves once they loaded, or
   * failed to, and after `timeoutMs` at most: a slow lookup never blocks Play.
   */
  async function preloadEntityEffects(timeoutMs = 8000): Promise<void> {
    const viewer = viewerSession.snapshot()
    const state = entityState()
    if (!viewer || !state) return
    preloadingEffects++
    try {
      wireEntityEffects(viewer, state)
      const loaded = playEffects?.loaded
      if (!loaded) return
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        loaded,
        new Promise<void>(resolve => (timer = setTimeout(resolve, timeoutMs)))
      ])
      clearTimeout(timer)
    } finally {
      preloadingEffects--
    }
  }

  return {
    entityEffects,
    wireEntityEffects,
    releaseEntityEffects,
    /** Whether a Play about to start still loads its effects. */
    isPreloading: () => preloadingEffects > 0,
    preloadEntityEffects,
    detachViewer() {
      releaseEntityEffects()
      const viewer = viewerSession.snapshot()
      if (viewer) effectSet?.set.detachViewer(viewer)
    },
    dispose() {
      isDisposed = true
      effectSet?.set.dispose()
      effectSet = null
    }
  }
}
export type PreviewEffects = ReturnType<typeof createPreviewEffects>
