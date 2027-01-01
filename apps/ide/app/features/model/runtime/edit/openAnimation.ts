import { createSignal } from '@solidjs/signals'
import type { AnimationDocument } from '@salplabs/editor-model'
import type { ModelEditPanelProps } from '../controllerTypes'
import type { ModelEditState } from './state'

/** The animation file beside the geometry. The session saves it, and the Animate panel edits it. */
export function createOpenAnimation(
  props: ModelEditPanelProps,
  { storedModelView, modelResource }: ModelEditState
) {
  const [connectedAnimationPaths, setConnectedAnimationPaths] = createSignal<string[]>([])
  const [animationDocument, setAnimationDocument] = createSignal<AnimationDocument | null>(null)
  const [activeAnimationPath, setActiveAnimationPath] = createSignal<string | null>(
    modelResource()?.value.value?.animationPath ?? props.animationPath ?? null
  )
  const [animationIds, setAnimationIds] = createSignal<string[]>([])
  const [selectedAnimation, setSelectedAnimation] = createSignal<string | null>(
    typeof storedModelView.selectedAnimation === 'string' ? storedModelView.selectedAnimation : null
  )
  const [animateStatus, setAnimateStatus] = createSignal<string | null>(null)

  return {
    connectedAnimationPaths,
    setConnectedAnimationPaths,
    animationDocument,
    setAnimationDocument,
    activeAnimationPath,
    setActiveAnimationPath,
    animationIds,
    setAnimationIds,
    selectedAnimation,
    setSelectedAnimation,
    animateStatus,
    setAnimateStatus
  }
}
export type OpenAnimation = ReturnType<typeof createOpenAnimation>
