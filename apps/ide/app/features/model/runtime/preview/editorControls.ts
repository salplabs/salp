import { createEffect, untrack, type Accessor } from '@solidjs/signals'
import type { PreviewHost } from './types'

/** Passes the tool, the selection and the display settings of the editor to the viewer. */
export function createEditorControls(
  { props, callbacks, viewerSession }: PreviewHost,
  isShownAsItem: Accessor<boolean>
) {
  function configureEditorControls() {
    const instance = viewerSession.snapshot()
    if (!instance) return
    instance.setTransformEndListener(transform => callbacks.onViewportTransform?.(transform))
    instance.setTransformChangeListener?.(transform =>
      callbacks.onViewportTransformLive?.(transform)
    )
    const settings = props.viewportSettings
    instance.setSnap?.(
      props.editSnap ?? false,
      settings ? { translation: settings.snapStep, rotation: settings.rotationSnapStep } : undefined
    )
    instance.setHiddenBones?.(props.hiddenBones ?? [])
    if (settings) {
      instance.setDisplayOptions?.({ grid: settings.grid, wireframe: settings.wireframe })
      instance.setTransformSpace?.(settings.transformSpace)
      if (instance.getProjection?.() !== settings.projection)
        instance.setProjection?.(settings.projection)
    }
    // Hover outlines only make sense where clicking selects something.
    instance.setHoverEnabled?.(props.editTool != null, hit => callbacks.onViewportHover?.(hit))
    // Shown as an item the model is scaled and turned: editing waits for the model view.
    const mode =
      !isShownAsItem() &&
      (props.editTool === 'move' ||
        props.editTool === 'rotate' ||
        props.editTool === 'scale' ||
        props.editTool === 'pivot')
        ? props.editTool
        : 'orbit'
    instance.setEditing(props.editSelection ?? null, mode, props.editExtraSelections ?? [])
  }

  createEffect(
    () => props.coordinateOverlays,
    next => untrack(() => viewerSession.snapshot()?.setCoordinateOverlays?.(next ?? [])),
    { defer: true }
  )

  createEffect(
    () =>
      [
        props.editTool,
        props.editSelection,
        props.editExtraSelections,
        props.editSnap,
        props.viewportSettings,
        props.hiddenBones,
        isShownAsItem()
      ] as const,
    () => untrack(() => configureEditorControls()),
    { defer: true }
  )
  return { configureEditorControls }
}
export type EditorControls = ReturnType<typeof createEditorControls>
