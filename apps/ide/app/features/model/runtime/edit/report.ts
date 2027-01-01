import { createEffect, untrack } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import { modelEditorFooterHints } from '../../modelFooterHints'
import type { ModelAnimationBinding } from '../animation/useModelAnimationBinding'
import type { ModelEditPanelCallbacks, ModelEditPanelProps } from '../controllerTypes'
import type { ModelRuntime } from '../runtime'
import type { OpenAnimation } from './openAnimation'
import type { ModelEditState } from './state'
import type { UvTexture } from './uvTexture'

/** Tells the workbench what the studio is doing, for its actions and the hints in the footer. */
export function createStateReport(
  props: ModelEditPanelProps,
  callbacks: () => ModelEditPanelCallbacks | undefined,
  runtime: ModelRuntime,
  {
    state,
    openAnimation,
    animation,
    texture
  }: {
    state: ModelEditState
    openAnimation: OpenAnimation
    animation: ModelAnimationBinding
    texture: UvTexture
  }
) {
  const { selection, sidePanel, modelClipboard, modelResource } = state
  const { clock, keys, transport } = animation

  const hints = runtime.footerHints(
    () => props.footerHints,
    () =>
      modelEditorFooterHints({
        tool: selection.tool(),
        hasSelection: selection.selectionKind() !== null,
        animateOpen: sidePanel() === 'animate',
        hasKeyframe: keys.time() !== null
      })
  )

  function report() {
    const panel = sidePanel()
    const selectionKind = selection.selectionKind()
    callbacks()?.onStateChange?.({
      tool: selection.tool(),
      panel,
      outlinerCollapsed: state.outlinerCollapsed(),
      snap: selection.snap(),
      hasSelection: selectionKind !== null,
      canAddToBone: selection.currentBone() !== null,
      selectionKind,
      selectionCount: selection.selectionCount(),
      canPaste: modelClipboard() !== null,
      texturePath: texture.resolveTextureFilePath(),
      cameraView: selection.cameraView(),
      viewport: { ...selection.viewport() },
      animate:
        panel === 'animate'
          ? {
              animationIds: openAnimation.animationIds(),
              selectedAnimation: openAnimation.selectedAnimation(),
              playingIds: [...clock.playingAnimationIds()],
              playing: transport.animatePlaying(),
              time: clock.animateTime(),
              length: clock.animateLength()
            }
          : null
    })
    hints.invalidate()
  }

  let isScheduled = false
  /** Reports the state after the flush, when everything the command set can be read. */
  function emitState() {
    if (isScheduled) return
    isScheduled = true
    void whenSettled(
      () => {
        isScheduled = false
        report()
      },
      { owner: null }
    )
  }

  createEffect(
    () => [
      selection.tool(),
      sidePanel(),
      modelClipboard(),
      state.texturePath(),
      modelResource()?.history.undoSize,
      modelResource()?.history.redoSize
    ],
    () => untrack(emitState),
    { defer: true }
  )

  return { emitState }
}
