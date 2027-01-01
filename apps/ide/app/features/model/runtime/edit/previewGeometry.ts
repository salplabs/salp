import { createSignal, onCleanup } from '@solidjs/signals'
import { createEditableGeometryPreview, type GeometryEntry } from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import { plainGeometry } from '../geometryDraft'
import type { ModelEditState } from './state'

/** The geometry the viewport draws. It gets the changes of a gesture once per frame. */
export function createPreviewGeometry({ selection, previewRef }: ModelEditState) {
  const [geometry, setGeometry] = createSignal<GeometryEntry | null>(null)
  const preview = createEditableGeometryPreview()
  const pending = new Map<string, GeometryChange>()
  let frame: number | null = null

  function build(changes?: readonly GeometryChange[]) {
    const edited = selection.activeGeometry()
    return edited ? preview.build(plainGeometry(edited), changes, edited) : null
  }

  function cancelFrame() {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    pending.clear()
  }
  onCleanup(cancelFrame)

  function applyPending() {
    frame = null
    const changes = [...pending.values()]
    pending.clear()
    const next = build(changes)
    if (!next) return
    setGeometry(next)
    void previewRef()?.updateGeometry(next, changes)
  }

  return {
    geometry,

    /** Draws the geometry as it is now. */
    reset() {
      cancelFrame()
      setGeometry(build())
    },

    /** Draws a change with the next frame. Without one, rebuilds all bones. */
    change(change: GeometryChange | null) {
      const patch: GeometryChange = change ?? { kind: 'topology' }
      const isTopology = patch.kind === 'topology'
      if (isTopology) pending.clear()
      if (!pending.has('topology'))
        pending.set(isTopology ? 'topology' : JSON.stringify(patch), patch)
      frame ??= requestAnimationFrame(applyPending)
    },

    // What a change of the selected element redraws.
    cubePatch(kind: 'cube-geometry' | 'cube-uv' = 'cube-geometry'): GeometryChange | null {
      const bone = selection.currentBone()
      const cube = selection.selectedCubeIndex()
      return bone && cube !== null && selection.currentCube()
        ? { kind, bone: bone.name, cube }
        : null
    },
    bonePatch(): GeometryChange | null {
      const bone = selection.currentBone()
      return bone ? { kind: 'bone-transform', bone: bone.name } : null
    },
    locatorPatch(): GeometryChange | null {
      const bone = selection.currentBone()
      const locator = selection.selectedLocatorName()
      return bone && locator && selection.currentLocator()
        ? { kind: 'locator', bone: bone.name, locator }
        : null
    }
  }
}
export type PreviewGeometry = ReturnType<typeof createPreviewGeometry>
